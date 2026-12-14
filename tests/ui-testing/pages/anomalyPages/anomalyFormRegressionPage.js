// Copyright 2026 OpenObserve Inc.

const { expect } = require('@playwright/test');
const MonacoEditorHelper = require('../../playwright-tests/utils/MonacoEditorHelper.js');

/**
 * AnomalyFormRegressionPage — the anomaly form's inline interval errors and its custom SQL text.
 */
class AnomalyFormRegressionPage {
  constructor(page) {
    this.page = page;
    this.monaco = new MonacoEditorHelper(page);
    this.histogramError = page.locator('[data-test="anomaly-histogram-interval-error"]');
    this.scheduleError = page.locator('[data-test="anomaly-schedule-interval-error"]');
    this.customSql = page.locator('[data-test="anomaly-custom-sql"]');
    this.alertsMenuLink = page.locator('[data-test="menu-link-\\/alerts-item"]');
    this.alertListPage = page.locator('[data-test="alert-list-page"]');
    this.anomalyTab = page.locator('[data-test="alert-list-tab-anomalyDetection"]');
  }

  async expectAnomalyDetectionOn() {
    await this.alertsMenuLink.click();
    await expect(this.alertListPage).toBeVisible({ timeout: 30000 });
    await expect(this.anomalyTab, 'anomaly detection must be on; this spec runs only in the ENT overlay').toBeVisible({
      timeout: 30000,
    });
  }

  async expectResolutionError(text) {
    await expect(this.histogramError).toBeVisible({ timeout: 15000 });
    await expect(this.histogramError).toContainText(text);
  }

  async expectScheduleError(text) {
    await expect(this.scheduleError).toBeVisible({ timeout: 15000 });
    await expect(this.scheduleError).toContainText(text);
  }

  /** Monaco renders spaces as non-breaking ones, so the text is normalised before matching. */
  async expectCustomSqlReads(stream) {
    await expect
      .poll(async () => ((await this.monaco.getContent(this.customSql)) || '').replace(/\u00a0/g, ' '), {
        timeout: 15000,
      })
      .toContain(`FROM "${stream}"`);
  }
}

module.exports = { AnomalyFormRegressionPage };
