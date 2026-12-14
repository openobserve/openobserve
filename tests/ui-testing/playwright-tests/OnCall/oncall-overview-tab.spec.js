// Copyright 2026 OpenObserve Inc.

// #17735: an on-call page opens on Overview with the rule that fired and the alert's runbook, or Add runbook without one.

const { test, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const {
  orgId,
  uniqueName,
  isOnCallAvailable,
  seedOnCallStream,
  createPagingAlert,
  waitForPages,
  createTeam,
  deleteTeamById,
} = require('../utils/oncall-seed.js');
const {
  deleteAlertInDefaultFolder,
  deleteLogStream,
  resolveOnCallResponse,
} = require('../utils/regression-alert-fixtures.js');

const RUNBOOK = 'https://runbooks.example.com/checkout-latency';

test.describe('On-call page Overview tab (#17735)', { tag: ['@oncall', '@enterprise', '@oncallOverview'] }, () => {
  test.describe.configure({ mode: 'serial' });
  const created = { stream: null, teamId: null, alerts: [], pages: {}, skip: '' };

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(360000);
    const page = await browser.newPage();
    try {
      const probe = await isOnCallAvailable(page);
      if (!probe.available) {
        created.skip = probe.reason || 'on-call is not available';
        return;
      }
      created.teamId = (await createTeam(page, { name: uniqueName('ovn_a_overview_team') })).id;
      created.stream = uniqueName('ovn_a_overview_s');
      await seedOnCallStream(page, created.stream, { minutes: 5 });
      for (const [key, runbookUrl] of [
        ['runbook', RUNBOOK],
        ['none', undefined],
      ]) {
        const alert = await createPagingAlert(page, {
          name: uniqueName(`ovn_a_overview_${key}`),
          stream: created.stream,
          teamId: created.teamId,
          priority: 3,
          runbookUrl,
        });
        created.alerts.push(alert.id);
        const [record] = await waitForPages(page, { alertId: alert.id, teamId: created.teamId });
        created.pages[key] = record.id;
      }
    } finally {
      await page.close();
    }
  });

  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage();
    try {
      for (const id of created.alerts) await deleteAlertInDefaultFolder(page, id);
      for (const id of Object.values(created.pages)) await resolveOnCallResponse(page, id);
      if (created.teamId) await deleteTeamById(page, created.teamId);
      if (created.stream) await deleteLogStream(page, created.stream);
    } finally {
      await page.close();
    }
  });

  test.beforeEach(async ({ page }, testInfo) => {
    test.skip(!!created.skip, created.skip);
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
  });

  test('a page from an alert with a runbook opens on Overview with the rule and the runbook link', async ({ page }) => {
    const pm = new PageManager(page);
    await pm.oncallResponseDetailPage.goto(orgId(), created.pages.runbook);
    await pm.oncallOverviewPage.expectOpenedOnOverview();
    await pm.oncallOverviewPage.expectRunbookLink(RUNBOOK);
  });

  test('a page from an alert without a runbook offers Add runbook', async ({ page }) => {
    const pm = new PageManager(page);
    await pm.oncallResponseDetailPage.goto(orgId(), created.pages.none);
    await pm.oncallOverviewPage.expectOpenedOnOverview();
    await pm.oncallOverviewPage.expectAddRunbook();
  });
});
