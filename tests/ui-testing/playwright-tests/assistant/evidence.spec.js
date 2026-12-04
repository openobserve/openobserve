// Copyright 2026 OpenObserve Inc.
// Evidence and actions with the flag on: query blocks, the trail, citations, the footer, findings and link cards.

import { test, expect } from "@playwright/test";

import { AssistantPage } from "../../pages/assistantPage.js";

const loadHarness = () => import("./harness/setup.mjs");

// The URL-safe base64 the explorers read their `query` param in.
const decode = (value) =>
  Buffer.from(String(value).replace(/-/g, "+").replace(/_/g, "/").replace(/\./g, "="), "base64").toString("utf8");

// Every search URL the UI sends, one-shot or streaming.
const SEARCH_URL = /\/_search(_multi)?(_stream)?(\?|$)/;

// The SQL of a search body, which the streaming endpoints send base64-encoded.
function searchSql(body) {
  let sql;
  try {
    sql = JSON.parse(body).query?.sql;
  } catch {
    return body;
  }
  return typeof sql === "string" ? decode(sql) : body;
}

test.describe("assistant evidence", () => {
  let assistant;
  let harness;

  const logsUrl = () =>
    `${harness.ENV.appUrl}/logs?org_identifier=${harness.ENV.org}&stream=e2e_automate&stream_type=logs`;

  async function openOnLogs(page) {
    await page.goto(logsUrl(), { waitUntil: "domcontentloaded" });
    await expect(assistant.headerButton).toHaveAttribute("data-state", "idle", { timeout: 30_000 });
    await assistant.open("header");
    await expect(assistant.composer()).toBeVisible();
  }

  async function ask(page, scenario, text = "why 5xx?") {
    await harness.nextScenario(page, scenario);
    await assistant.send(text);
    await expect(assistant.transcript()).not.toHaveAttribute("aria-busy", "true", { timeout: 20_000 });
  }

  // Search requests sent after a mark, so "never executed" is checked on the wire.
  function watchSearches(page) {
    const sent = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && SEARCH_URL.test(request.url())) sent.push(searchSql(request.postData() ?? ""));
    });
    return sent;
  }

  test.beforeEach(async ({ context, page }) => {
    harness = await loadHarness();
    await harness.installMocks(context, harness.createMockState());
    await harness.login(page);
    assistant = new AssistantPage(page);
  });

  test("EVID-01 Open in Logs carries the exact SQL, stream and absolute range and never runs it", { tag: ["@mock", "@stack-ee"] }, async ({ page }) => {
    await openOnLogs(page);
    await ask(page, "complete");
    const block = assistant.answer().locator('[data-test="assistant-query-block"]').first();
    await expect(block).toBeVisible();
    await expect(block).toHaveAttribute("aria-label", /^SQL query on default, .+–.+/);
    await expect(block.locator('[data-test="assistant-query-run"]')).toBeVisible();
    await expect(block.locator('[data-test="assistant-query-text-copy"]')).toBeVisible();
    const searches = watchSearches(page);
    await block.locator('[data-test="assistant-query-open"]').click();
    await expect.poll(() => new URL(page.url()).searchParams.get("type")).toBe("ai_chat_query");
    const params = new URL(page.url()).searchParams;
    expect(params.get("stream")).toBe("default");
    expect(decode(params.get("query"))).toContain('FROM "default"');
    expect(Number(params.get("to")) - Number(params.get("from"))).toBe(15 * 60_000 * 1000);
    expect(params.has("run")).toBe(false);
    await page.waitForTimeout(1_500);
    expect(searches.filter((body) => body.includes("approx_percentile_cont"))).toEqual([]);
  });

  test("EVID-01 Run shows the rows inline through the reader's own search and sends no assistant turn", { tag: ["@mock"] }, async ({ page }) => {
    await openOnLogs(page);
    await ask(page, "complete");
    const block = assistant.answer().locator('[data-test="assistant-query-block"]').first();
    await expect(block).toBeVisible();
    const searched = [];
    // Only the block's query is answered here; the Logs page's own searches go to the server.
    await page.route(SEARCH_URL, (route) => {
      const sql = searchSql(route.request().postData() ?? "");
      if (!sql.includes("approx_percentile_cont")) return route.fallback();
      searched.push(sql);
      const hits = [{ service: "checkout", p95: 812 }, { service: "cart", p95: 140 }];
      return route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body:
          `event: search_response_metadata\ndata: ${JSON.stringify({ results: { took: 12, total: 2, hits: [] } })}\n\n` +
          `event: search_response_hits\ndata: ${JSON.stringify({ results: { hits } })}\n\n`,
      });
    });
    const turns = await page.evaluate(() => window.__o2mock.requests.length);
    const before = page.url();
    await block.locator('[data-test="assistant-query-run"]').click();
    const results = block.locator('[data-test="assistant-query-results"]');
    await expect(results).toHaveAttribute("data-state", "done", { timeout: 15_000 });
    await expect(block.locator('[data-test="assistant-query-summary"]')).toContainText("2");
    await expect(block.locator('[data-test="assistant-query-table"]')).toContainText("checkout");
    await expect(block.locator('[data-test="assistant-query-table"]')).toContainText("812");
    expect(searched).toHaveLength(1);
    expect(page.url()).toBe(before);
    expect(await page.evaluate(() => window.__o2mock.requests.length)).toBe(turns);
  });

  test("EVID-03 a citation is a superscript that leads to its numbered source", { tag: ["@mock"] }, async ({ page }) => {
    await openOnLogs(page);
    await ask(page, "cite");
    const answer = assistant.answer();
    await expect(answer).not.toContainText("[^");
    // Citations number in the order the answer first cites them, so [^call_3] reads 1 and [^call_1] reads 2.
    const mark = answer.locator('[data-test="assistant-claim-1"]').first();
    await expect(mark).toHaveAttribute("data-call-id", "call_3");
    await expect(mark).toHaveAttribute("aria-label", /^Source 1: Queried default · /);
    await expect(answer.locator('[data-test="assistant-claim-2"]').first()).toHaveAttribute("data-call-id", "call_1");
    const sources = answer.locator('[data-test="assistant-sources"]');
    await expect(sources.locator("li")).toHaveCount(2);
    await mark.click();
    const source = sources.locator('[data-test="assistant-source-1"]');
    await expect(source).toBeFocused();
    await expect(source).toHaveAttribute("data-call-id", "call_3");
    await expect(source.locator('[data-test="assistant-source-query"]')).toContainText('FROM "default"');
    await expect(source.locator('[data-test="assistant-source-open-1"]')).toHaveText("Open in Logs");
  });

  test("EVID-04 Re-run for now sends the same prompt over a window ending now, the draft untouched", { tag: ["@mock"] }, async ({ page }) => {
    // Re-run for now is offered once the answer's data is an hour old, so the page runs two hours past the mock's windows.
    await page.clock.install({ time: Date.now() + 2 * 3_600_000 });
    await openOnLogs(page);
    await ask(page, "complete", "why are checkout requests failing?");
    await assistant.composer().fill("half typed");
    await expect(assistant.answer().locator('[data-test="assistant-answer-age"]')).toBeVisible();
    await harness.nextScenario(page, "complete");
    await assistant.answer().locator('[data-test="assistant-rerun"]').click();
    const rerun = assistant.transcript().locator('[data-test="assistant-message-rerun"]');
    await expect(rerun).toHaveText(/^Re-run for \d\d:\d\d–\d\d:\d\d /);
    await expect(assistant.transcript().locator('[data-test="assistant-message-user"]').last()).toContainText(
      "why are checkout requests failing?",
    );
    await expect(assistant.composer()).toHaveValue("half typed");
  });

  test("EVID-05 an inconclusive findings card says so and asserts no cause", { tag: ["@mock"] }, async ({ page }) => {
    await openOnLogs(page);
    await ask(page, "findings_inconclusive");
    const card = assistant.answer().locator('[data-test="assistant-findings"]');
    await expect(card).toBeVisible();
    await expect(card).toHaveAttribute("data-confidence", "inconclusive");
    await expect(card.locator('[data-test="assistant-answer-confidence-label"]')).toHaveText("Inconclusive");
    await expect(card.locator('[data-test="assistant-findings-cause"]')).toHaveText("");
    await expect(card.locator('[data-test="assistant-findings-unknown"]')).toContainText("payments pool metrics");
  });

  test("EVID-06 the trail is one collapsed line, honest per step, and keyed by call_id", { tag: ["@mock"] }, async ({ page }) => {
    await openOnLogs(page);
    await ask(page, "complete");
    const toggle = assistant.answer().locator('[data-test="assistant-queries-line"]');
    await expect(toggle).toHaveText(/^Listed streams, read the default schema, and ran 1 query · 3 steps( · .+)?$/);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(assistant.answer().locator('[data-test="assistant-queries-range"]')).toHaveText(/^Evaluated \d\d:\d\d–\d\d:\d\d$/);
    await expect(assistant.answer().locator('[data-test="assistant-queries-row-call_1"]')).toContainText("Listed streams · 3 streams");
    await expect(assistant.answer().locator('[data-test="assistant-queries-row-call_3"]')).toContainText('FROM "default"');
    await expect(assistant.answer().locator('[data-test="assistant-queries-count-call_3"]')).toHaveText("4 rows");
  });

  test("EVID-07 a failed step stays visible under the collapsed trail and is never green", { tag: ["@mock"] }, async ({ page }) => {
    await openOnLogs(page);
    await ask(page, "error");
    // The turn's outcome says it failed; the trail keeps the failed step, in the error tone, one click away.
    await expect(assistant.outcome()).toHaveAttribute("data-kind", "failed");
    const toggle = assistant.answer().locator('[data-test="assistant-queries-line"]');
    await expect(toggle).toHaveText(/^1 step failed( · .+)?$/);
    await toggle.click();
    const row = assistant.answer().locator('[data-test="assistant-queries-row-call_e1"]');
    await expect(row.locator(".text-status-error-text")).toHaveCount(1);
    await expect(row.locator('[class*="success"]')).toHaveCount(0);
    await row.locator("button").first().click();
    await expect(assistant.answer().locator('[data-test="assistant-queries-body-call_e1"]')).toContainText(
      "Search field not found: latency",
    );
  });

  test("EVID-08 a navigation frame becomes a link card that opens only on its click", { tag: ["@mock"] }, async ({ page }) => {
    await openOnLogs(page);
    await expect.poll(() => page.url(), { timeout: 15_000 }).not.toContain("from=NaN");
    await assistant.waitForLogsUrlSynced();
    const before = page.url();
    await ask(page, "navigation_card");
    const card = assistant.answer().locator('[data-test="assistant-link-card"]');
    await expect(card).toHaveCount(1);
    await expect(card.locator('[data-test="assistant-link-card-title"]')).toHaveText("Open in Logs");
    expect(page.url()).toBe(before);
    await card.locator('[data-test="assistant-link-card-open"]').click();
    await expect.poll(() => new URL(page.url()).searchParams.get("type")).toBe("ai_chat_query");
    expect(new URL(page.url()).searchParams.get("stream")).toBe("default");
  });

  test("SEC-10 link targets are typed: the route of resource_type, the session's org, chatId only", { tag: ["@mock"] }, async ({ page }) => {
    await openOnLogs(page);
    await ask(page, "nav_path_override");
    const card = assistant.answer().locator('[data-test="assistant-link-card"]');
    await expect(card.locator('[data-test="assistant-link-card-title"]')).toHaveText("Open dashboard “Checkout”");
    await expect(card).not.toContainText("Sign out now");
    const href = await card.locator('[data-test="assistant-link-card-open"]').getAttribute("href");
    expect(href).toContain("/dashboards/view");
    expect(href).toContain("dashboard=d_checkout");
    expect(href).not.toContain("logout");

    await ask(page, "nav_org_override");
    const alert = assistant.answer().locator('[data-test="assistant-link-card"]');
    const alertHref = await alert.locator('[data-test="assistant-link-card-open"]').getAttribute("href");
    expect(alertHref).toContain(`org_identifier=${harness.ENV.org}`);
    expect(alertHref).not.toContain("evil_org");

    await ask(page, "assistant_stage_link");
    const chat = assistant.answer().locator('[data-test="assistant-link-card"]');
    await expect(chat).toHaveAttribute("data-source", "markdown");
    const chatHref = await chat.locator('[data-test="assistant-link-card-open"]').getAttribute("href");
    expect(chatHref).toContain("/assistant/0190f3a0-0000-7000-8000-000000000abc");
    for (const key of ["assistant=", "object=", "ref="]) expect(chatHref).not.toContain(key);
  });
});
