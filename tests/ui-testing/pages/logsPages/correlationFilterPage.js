// Saved correlation filters: seeding a filtered Logs/Traces URL, Explore from Streams, and the browser-stored keys.

import { expect } from "@playwright/test";
import { getOrgIdentifier } from "../../playwright-tests/utils/cloud-auth.js";

const ORG = () => getOrgIdentifier() || "default";
const b64 = (s) => Buffer.from(s).toString("base64");

export class CorrelationFilterPage {
  constructor(page) {
    this.page = page;
    this.streamSearch = '[data-test="streams-search-stream-input-field"]';
  }

  /** Rows alternating nsA/nsB in k8s_namespace, a field of the default-tracked k8s-namespace group, stamped one second apart ending now. */
  static rows(tag, count) {
    return Array.from({ length: count }, (_, i) => ({
      _timestamp: (Date.now() - (i + 1) * 1000) * 1000,
      k8s_namespace: i % 3 === 0 ? "nsA" : "nsB",
      level: "info",
      message: `${tag} ${i}`,
    }));
  }

  baseUrl() {
    return (process.env.ZO_BASE_URL || "").replace(/\/+$/, "");
  }

  async openLogs(stream, { streamType = "logs", where } = {}) {
    const params = new URLSearchParams({
      org_identifier: ORG(), stream_type: streamType, stream, period: "15m", refresh: "0",
      type: "stream_explorer", show_histogram: "true", defined_schemas: "user_defined_schema", quick_mode: "false",
    });
    if (where) params.set("query", b64(where));
    await this.page.goto(`${this.baseUrl()}/web/logs?${params}`);
  }

  async openTraces(stream, { where } = {}) {
    const params = new URLSearchParams({ org_identifier: ORG(), stream, period: "15m", refresh: "0" });
    if (where) params.set("query", b64(where));
    await this.page.goto(`${this.baseUrl()}/web/traces?${params}`);
  }

  // The real Explore button, not a typed URL: the leak lived in the click path.
  async exploreFromStreamsPage(stream) {
    await this.page.goto(`${this.baseUrl()}/web/streams?org_identifier=${ORG()}`);
    const search = this.page.locator(this.streamSearch);
    await search.waitFor({ state: "visible", timeout: 40000 });
    await search.fill(stream);
    const row = this.page
      .locator('[data-test="log-stream-table"] tbody tr')
      .filter({ has: this.page.locator(`[data-test="log-stream-name-cell-${stream}"]`) });
    await expect(row).toHaveCount(1, { timeout: 90000 });
    await row.locator('[data-test="log-stream-explore-btn"]').click({ force: true });
    await this.page.waitForURL(/\/web\/logs/, { timeout: 30000 });
  }

  /** The decoded `query` URL param ("" when the URL has none). */
  urlQuery() {
    const raw = new URL(this.page.url()).searchParams.get("query");
    if (!raw) return "";
    return Buffer.from(raw.replace(/\.+$/, ""), "base64").toString("utf8");
  }

  /** Stored correlation-filter keys of one stream, for any key scope. */
  savedFilterKeys(stream) {
    return this.page.evaluate(
      (name) => Object.keys(localStorage).filter((k) => k.startsWith("oo_correlation_filters") && k.endsWith(`_${name}`)),
      stream,
    );
  }

  /** Fails loudly when the org's effective identity config no longer tracks the group the spec relies on. */
  static expectGroupTracked(identity, groupId) {
    expect(identity.tracked_alias_ids || [], `group ${groupId} must be in the org's tracked_alias_ids`).toContain(groupId);
  }

  async expectSavedFilterKeys(stream, predicate, message) {
    await expect
      .poll(async () => predicate(await this.savedFilterKeys(stream)), { message, timeout: 30000 })
      .toBe(true);
  }
}
