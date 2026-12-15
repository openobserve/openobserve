// Importing alerts from a JSON file on the Alerts page, and what the import reports back.

import { expect } from "@playwright/test";
import { getOrgIdentifier } from "../../playwright-tests/utils/cloud-auth.js";

export class AlertImportPage {
  constructor(page) {
    this.page = page;
    this.importButton = page.locator('[data-test="alert-import"]');
    this.fileInput = page.locator('[data-test="alert-import-json-file-input-field"]');
    this.importJsonButton = page.locator('[data-test="alert-import-json-btn"]');
    this.errors = page.locator('[data-test^="alert-import-error-"]');
  }

  /** A one-alert import payload that sends to the given sink. */
  static alertFile(name, tzOffset, sink) {
    return [{
      name,
      org_id: "",
      stream_type: "logs",
      stream_name: sink.streamName,
      is_real_time: false,
      query_condition: {
        type: "custom",
        conditions: [{ column: "message", operator: "=", value: "x", ignore_case: false }],
        sql: null, promql: null, promql_condition: null, aggregation: null, vrl_function: null, search_event_type: null, multi_time_range: [],
      },
      trigger_condition: { period: 10, operator: ">=", threshold: 0, frequency: 5, cron: "", frequency_type: "minutes", silence: 0, timezone: "UTC", tolerance_in_secs: null },
      destinations: [sink.destinationName],
      context_attributes: {},
      row_template: "",
      description: "",
      enabled: false,
      tz_offset: tzOffset,
    }];
  }

  /** Alerts of the folder whose name is in `names`. */
  static async alertsNamed(api, folder, names) {
    return (await api.fetchAlertsInFolder(folder)).filter((a) => names.includes(a.name));
  }

  async open() {
    const org = getOrgIdentifier() || "default";
    // Import validates destinations against the list the page loaded, so it must have arrived first.
    const destinationsLoaded = this.page.waitForResponse((r) => /\/alerts\/destinations\?/.test(r.url()) && r.ok(), { timeout: 60000 });
    await this.page.goto(`${process.env.ZO_BASE_URL.replace(/\/$/, "")}/web/alerts?org_identifier=${org}`);
    await destinationsLoaded;
    await this.importButton.click();
    await expect(this.importJsonButton).toBeVisible({ timeout: 30000 });
  }

  async importFile(filePath) {
    await this.fileInput.setInputFiles(filePath);
    await expect(this.importJsonButton).toBeEnabled({ timeout: 15000 });
    await this.importJsonButton.click();
  }

  async expectBackOnAlertList() {
    await expect(this.page).not.toHaveURL(/action=import/, { timeout: 30000 });
    await expect(this.importJsonButton).toBeHidden({ timeout: 30000 });
  }

  async expectRefusedWith(text) {
    await expect(this.errors.first()).toBeVisible({ timeout: 15000 });
    await expect(this.errors.first()).toContainText(text);
    await expect(this.page).toHaveURL(/action=import/);
  }
}
