// A self-hosted enterprise server with O2_SLACK_ENABLED off shows no Slack anywhere (AC-1.4, AC-1.5, decision 2026-10-19).
const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const { SlackPages, api } = require('../../pages/slackPages/index.js');
const { getOrgIdentifier, isCloudEnvironment } = require('../utils/cloud-auth.js');

const { BASE } = api;

const ORG = getOrgIdentifier() || 'default';
// Cloud test users are not members of _meta.
const ORGS = isCloudEnvironment() ? [ORG] : [ORG, '_meta'];

test.describe.configure({ mode: 'serial' });

test.describe('Slack turned off on the server', { tag: ['@slack', '@enterprise'] }, () => {
  let reason = null;

  test.beforeAll(async ({ playwright }) => {
    const request = await playwright.request.newContext();
    const config = await api.orgConfig(request, ORG);
    await request.dispose();
    if (typeof config.slack_enabled !== 'boolean') {
      throw new Error(`GET /api/${ORG}/config has no boolean slack_enabled: ${JSON.stringify(config.slack_enabled)}`);
    }
    reason = config.slack_enabled ? null : config.slack_disabled_reason;
  });

  // Settings, the resources list and the user menu all hide Slack for every disabled reason, not just the flag.
  test.beforeEach(() => {
    test.skip(reason === null, `needs a server where Slack is off for ${ORG}; this one reports slack_enabled=true`);
  });

  for (const org of ORGS) {
    test(`Settings in ${org} has no Slack entry and a Slack link lands on General`, async ({ page }) => {
      const slack = new SlackPages(page);
      await page.goto(`${BASE()}/web/settings/general?org_identifier=${org}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-test="section-rail"]')).toBeVisible({ timeout: 30000 });
      await expect(page.locator('[data-test="general-settings-tab"]').first()).toBeVisible({ timeout: 30000 });
      await expect(page.locator('[data-test^="slack-settings-tab"]')).toHaveCount(0);

      await page.goto(`${BASE()}/web/settings/slack?org_identifier=${org}`, { waitUntil: 'domcontentloaded' });
      await expect(page).toHaveURL(/\/settings\/general/, { timeout: 30000 });
      await expect(slack.settings.root).toHaveCount(0);
      await expect(page.locator('[data-test="section-rail"]')).not.toContainText('Slack');
    });
  }

  test('the role editor is offered no Slack resource', async ({ playwright }) => {
    const request = await playwright.request.newContext();
    const { status, body } = await api.call(request, 'get', `/api/${ORG}/resources`);
    await request.dispose();
    expect(status).toBe(200);
    const keys = body.map((r) => r.key);
    expect(keys).toContain('stream');
    expect(keys).not.toContain('slack_integration');
  });

  test('the user menu has no Linked accounts while Slack is off', async ({ page }) => {
    const slack = new SlackPages(page);
    await navigateToBase(page);
    await slack.linkedAccounts.profileMenu.click();
    await expect(page.locator('[data-test="menu-link-logout-item"]')).toBeVisible({ timeout: 10000 });
    await expect(slack.linkedAccounts.menuItem).toHaveCount(0);
  });
});
