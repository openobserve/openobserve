// aiDatasetsPage.js — Page object for AI Observability Datasets (list, Import Dataset drawer, detail).
// Route: /web/ai/datasets?org_identifier={org}

import { expect } from "@playwright/test";
import {
  getAuthHeaders,
  getOrgIdentifier,
} from "../../playwright-tests/utils/cloud-auth.js";

export class AiDatasetsPage {
  constructor(page) {
    this.page = page;

    this.listPage = page.locator('[data-test="ai-datasets-list-page"]');
    this.importButton = page.locator('[data-test="ai-datasets-import-btn"]');
    this.drawer = page.locator('[data-test="ai-datasets-create-drawer"]');
    this.fileField = page.locator(
      '[data-test="ai-datasets-import-file-field"]',
    );
    this.fileError = page.locator(
      '[data-test="ai-datasets-import-file-error"]',
    );
    this.nameField = page.locator(
      '[data-test="ai-datasets-create-name-field"]',
    );
    this.submitButton = this.drawer.locator(
      '[data-test="o-drawer-primary-btn"]',
    );
    this.detailPage = page.locator('[data-test="ai-dataset-detail-page"]');
    this.detailItemsTable = page.locator(
      '[data-test="ai-dataset-detail-items-table"]',
    );
  }

  datasetsApiUrl(suffix = "") {
    return `${process.env["ZO_BASE_URL"]}/api/${getOrgIdentifier()}/datasets${suffix}`;
  }

  async gotoList() {
    await this.page.goto(
      `${process.env["ZO_BASE_URL"]}/web/ai/datasets?org_identifier=${getOrgIdentifier()}`,
    );
    await expect(this.listPage).toBeVisible({ timeout: 30000 });
  }

  async openImportDrawer() {
    await this.importButton.click();
    await expect(this.drawer).toBeVisible();
    await expect(this.fileField).toBeAttached();
  }

  async chooseCsv(fileName, csv) {
    await this.fileField.setInputFiles({
      name: fileName,
      mimeType: "text/csv",
      buffer: Buffer.from(csv),
    });
  }

  async typeName(name) {
    await this.nameField.fill(name);
  }

  async expectName(name) {
    await expect(this.nameField).toHaveValue(name);
  }

  async submit() {
    await this.submitButton.click();
  }

  async expectFileRequired() {
    await expect(this.fileError).toBeVisible();
    await expect(this.drawer).toBeVisible();
  }

  // The import opens the new dataset; returns its id from the URL.
  async expectDetailOpened() {
    await expect(this.page).toHaveURL(/\/web\/ai\/datasets\/\d+/, {
      timeout: 30000,
    });
    await expect(this.detailPage).toBeVisible();
    return this.page.url().match(/\/datasets\/(\d+)/)[1];
  }

  async expectDetailItems(inputs) {
    for (const input of inputs) {
      await expect(this.detailItemsTable).toContainText(input, {
        timeout: 15000,
      });
    }
  }

  async findDatasetIdByNameViaApi(name) {
    const response = await this.page.request.get(this.datasetsApiUrl(), {
      headers: getAuthHeaders(),
    });
    expect(response.status(), await response.text()).toBe(200);
    const found = (await response.json()).list.find((d) => d.name === name);
    return found ? found.id : null;
  }

  async getDatasetViaApi(id) {
    const response = await this.page.request.get(
      this.datasetsApiUrl(`/${id}`),
      { headers: getAuthHeaders() },
    );
    expect(response.status(), await response.text()).toBe(200);
    return response.json();
  }
}
