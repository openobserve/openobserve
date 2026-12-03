const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const PageManager = require('../../pages/page-manager.js');
const { ingestRows, waitForSearchable } = require('../utils/auto-run-helpers.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');
const { deleteStream } = require('../utils/traces-api.js');

const LINK_ORG = getOrgIdentifier() || 'default';
const LINE_STREAM = `e2e_lnk_pat_${Math.random().toString(36).slice(2, 7)}`;

test.describe('Line links (4c Part C)', () => {
  test.beforeAll(async ({ request }) => {
    const base = (Date.now() - 4 * 60 * 1000) * 1000;
    const rows = Array.from({ length: 130 }, (_, i) => ({ _timestamp: base - i * 1000, level: 'info', message: `row-${i}` }));
    rows.push({ _timestamp: base + 8000, level: 'warn', message: 'dup-a' }, { _timestamp: base + 8000, level: 'warn', message: 'dup-b' });
    await ingestRows(request, LINK_ORG, LINE_STREAM, rows);
    await waitForSearchable(request, LINK_ORG, LINE_STREAM, rows.length);
  });

  test.afterAll(async ({ request }) => {
    await deleteStream(request, LINE_STREAM, { type: 'logs', org: LINK_ORG });
  });

  test('J-C29: after a grid run A, a Patterns run B is what Share names', async ({ page, request }) => {
    const pm = new PageManager(page);
    await pm.logsPage.runStreamInGrid(LINK_ORG, LINE_STREAM);
    const patterns = page.locator('[data-test="logs-patterns-toggle"]');
    await patterns.click();
    const extracted = page.waitForResponse((r) => /patterns\/extract/.test(r.url()) && r.status() === 200, { timeout: 60000 });
    await page.locator('[data-test="logs-search-bar-query-editor"] .monaco-editor').first().click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type("level = 'warn'");
    await page.locator('[data-test="logs-search-bar-refresh-btn"]').click();
    await extracted;
    await expect.poll(() => pm.logsPage.parseUrlParams(page.url()).logs_visualize_toggle, { timeout: 30000 }).toBe('patterns');
    const shared = await pm.logsPage.sharedLinkParams(request, LINK_ORG, await pm.logsPage.clickShareLinkAndGetUrl());
    const query = Buffer.from(shared.query.replace(/-/g, '+').replace(/_/g, '/').replace(/\./g, '='), 'base64').toString();
    expect(query).toBe("level = 'warn'");
    expect(shared.logs_visualize_toggle).toBe('patterns');
  });
});
