// Toast and API plumbing for the relative-range clamp message (#3782).

import { expect } from "@playwright/test";
import { getAuthHeaders } from "../../playwright-tests/utils/cloud-auth.js";
import { orgId } from "../../playwright-tests/utils/traces-api.js";
import { hexId, otlpAttr, otlpSpan } from "../tracesPages/tracesFixtures.js";

// The picker and the Traces page word a cut the same way, so a repeat collapses into one toast.
const LIMIT_TEXT = /exceeds the 1-hour limit/;

export class QueryLimitToastPage {
  constructor(page) {
    this.page = page;
    this.warningToast = '[data-test-variant="warning"]';
    this.duplicateBadge = '[data-test^="o-toast-count-"]';
  }

  static apiBase() {
    return (process.env.INGESTION_URL || process.env.ZO_BASE_URL || "").replace(/\/+$/, "");
  }

  static async setTracesMaxQueryRange(request, stream, hours) {
    const response = await request.put(
      `${QueryLimitToastPage.apiBase()}/api/${orgId()}/streams/${stream}/settings?type=traces`,
      { headers: getAuthHeaders(), data: { max_query_range: hours } },
    );
    expect(response.status(), `Precondition: max_query_range=${hours} must save on ${stream}`).toBe(200);
  }

  static spansFor(nowNs) {
    return Array.from({ length: 6 }, (_, i) =>
      otlpSpan({
        traceId: hexId(16),
        name: i % 2 ? "POST /reserve" : "GET /items",
        nowNs,
        agoMs: 60000 + i * 15000,
        durationNs: 20000000 + i * 1000000,
        attributes: [otlpAttr("http.status_code", 200)],
      }),
    );
  }

  // An OToast carries its variant and message as attributes; a repeat of an open toast adds a count badge instead of a second toast.
  limitToasts() {
    return this.page.locator(this.warningToast).filter({ hasText: LIMIT_TEXT });
  }

  async expectNoLimitToast() {
    await expect(this.limitToasts()).toHaveCount(0);
  }

  async expectOneLimitToast() {
    await expect(this.limitToasts()).toHaveCount(1, { timeout: 20000 });
    await expect(this.page.locator(this.duplicateBadge)).toHaveCount(0);
    // A second warning with different wording would not match the limit text, so count them all.
    await expect(this.page.locator(this.warningToast)).toHaveCount(1);
  }

  // The stream pickers press Escape, which closes an open toast, so a fast backend's toast can be gone before an after-the-fact assertion.
  async armWarningRecorder() {
    await this.page.evaluate(() => {
      const els = [];
      window.__warnings = [];
      window.__warningBadges = 0;
      const scan = () => {
        document.querySelectorAll('[data-test-variant="warning"]').forEach((el) => {
          let i = els.indexOf(el);
          if (i < 0) i = els.push(el) - 1;
          window.__warnings[i] = el.textContent || "";
        });
        window.__warningBadges = Math.max(
          window.__warningBadges,
          document.querySelectorAll('[data-test^="o-toast-count-"]').length,
        );
      };
      new MutationObserver(scan).observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      scan();
    });
  }

  async expectRecordedOneLimitToast() {
    await expect
      .poll(() => this.page.evaluate(() => window.__warnings.filter(Boolean).length), { timeout: 20000 })
      .toBe(1);
    const warnings = await this.page.evaluate(() => window.__warnings.filter(Boolean));
    expect(warnings[0]).toMatch(LIMIT_TEXT);
    expect(await this.page.evaluate(() => window.__warningBadges)).toBe(0);
  }
}
