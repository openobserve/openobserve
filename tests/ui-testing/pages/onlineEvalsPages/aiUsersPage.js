// aiUsersPage.js — Page object for AI Observability Cost & Usage > Users.
// Route: /web/ai/users?org_identifier={org}&stream={stream}

import { expect } from "@playwright/test";
import { getOrgIdentifier } from "../../playwright-tests/utils/cloud-auth.js";

export class AiUsersPage {
  constructor(page) {
    this.page = page;

    this.streamSelect = page.locator('[data-test="ai-users-stream"]');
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

  async expectUserListed(userId) {
    await expect(this.table).toContainText(userId, { timeout: 30000 });
  }

  async expectUserNotListed(userId) {
    await expect(this.table).not.toContainText(userId);
  }
}
