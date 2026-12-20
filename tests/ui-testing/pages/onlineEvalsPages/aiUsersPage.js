import { expect } from "@playwright/test";
import { getOrgIdentifier } from "../../playwright-tests/utils/cloud-auth.js";

export class AiUsersPage {
  constructor(page) {
    this.page = page;

    this.streamSelect = page.locator('[data-test="ai-users-stream-selector"]');
    this.noLlmSpans = page.locator('[data-test="ai-users-no-llm-spans"]');
    this.table = page.locator('[data-test="ai-users-table"]');
  }

  async gotoForStream(stream) {
    const org = getOrgIdentifier() || process.env["ORGNAME"] || "default";
    await this.page.goto(
      `${process.env["ZO_BASE_URL"]}/web/ai/users?org_identifier=${org}&stream=${stream}`,
    );
    await expect(this.streamSelect).toBeVisible({ timeout: 30000 });
  }

  async expectNoLlmSpansFor(stream) {
    await expect(this.noLlmSpans).toBeVisible({ timeout: 30000 });
    await expect(this.noLlmSpans).toContainText(stream);
    await expect(this.table).toHaveCount(0);
  }

  // A long opaque id shows only its prefix (shortUserId) and keeps the full id in the cell's title.
  userCell(userId) {
    return this.table
      .locator(`[title=${JSON.stringify(userId)}]`)
      .or(this.table.getByText(userId, { exact: true }));
  }

  async expectUserListed(userId) {
    await expect(this.userCell(userId).first()).toBeVisible({ timeout: 30000 });
  }

  async expectUserNotListed(userId) {
    await expect(this.userCell(userId)).toHaveCount(0);
  }
}
