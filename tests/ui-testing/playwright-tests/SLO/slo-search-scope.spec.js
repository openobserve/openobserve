/**
 * SLO list — search scope (This folder / All folders)
 *
 * A term typed with "All folders" selected reads SLOs from every folder and
 * adds a Folder column; "This folder" and an empty term stay on the open folder.
 * Names are derived before anything is seeded so afterAll can always sweep them.
 */

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const {
  seedMinimalStream,
  createSloViaApi,
  countDefinition,
  createSloFolder,
  deleteSlosByPrefix,
  deleteSloFoldersByPrefix,
  deleteFixturesByPrefix,
} = require('../utils/slo-seed.js');

const PREFIX = 'e2e_slo_scope';
const ORG = process.env['ORGNAME'];

test.describe.configure({ mode: 'serial' });

test.describe('SLO list search scope', { tag: ['@slo', '@sloSearchScope', '@all'] }, () => {
  let pm;
  let names;
  let openFolderId;

  test.beforeAll(async ({ browser }, testInfo) => {
    const stamp = Date.now();
    const wp = `${PREFIX}_w${testInfo.workerIndex}_${stamp}`;
    const term = `scope${stamp}`;
    names = {
      wp,
      term,
      stream: `${wp}_stream_${stamp}`,
      openFolder: `${wp}_open_${stamp}`,
      otherFolder: `${wp}_other_${stamp}`,
      inOpen: `${wp}_${term}_here`,
      inOther: `${wp}_${term}_away`,
    };
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await seedMinimalStream(page, names.stream);
      openFolderId = await createSloFolder(page, names.openFolder);
      const otherFolderId = await createSloFolder(page, names.otherFolder);
      const base = { stream: names.stream, goodExpr: 'status_code < 500' };
      await createSloViaApi(page, {
        ...countDefinition({ ...base, name: names.inOpen }), folder_id: openFolderId,
      });
      await createSloViaApi(page, {
        ...countDefinition({ ...base, name: names.inOther }), folder_id: otherFolderId,
      });
    } finally {
      await context.close();
    }
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test.afterAll(async ({ browser }) => {
    if (!names) return;
    const context = await browser.newContext();
    const page = await context.newPage();
    await deleteSlosByPrefix(page, `${names.wp}_`).catch(() => {});
    await deleteSloFoldersByPrefix(page, `${names.wp}_`);
    await deleteFixturesByPrefix(page, `${names.wp}_`).catch(() => {});
    await context.close();
  });

  test('All folders finds an SLO in another folder and adds a Folder column; This folder does not', {
    tag: ['@P0', '@smoke'],
  }, async () => {
    const list = pm.sloListPage;
    await list.gotoFolder(ORG, openFolderId);
    await list.search(names.term);
    await list.expectRowVisible(names.inOpen);
    await list.expectRowAbsent(names.inOther);
    await list.expectNoFolderColumn();

    await list.selectSearchScope('all');
    await list.expectRowVisible(names.inOther);
    await list.expectRowVisible(names.inOpen);
    await list.expectFolderCell(names.inOther, names.otherFolder);
    await list.expectFolderCell(names.inOpen, names.openFolder);

    await list.selectSearchScope('this');
    await list.expectRowAbsent(names.inOther);
    await list.expectRowVisible(names.inOpen);
    await list.expectNoFolderColumn();
  });

  test('All folders with an empty search stays on the open folder', {
    tag: ['@P1'],
  }, async () => {
    const list = pm.sloListPage;
    await list.gotoFolder(ORG, openFolderId);
    await list.selectSearchScope('all');
    await list.expectSearchScope('all');
    await list.expectNoFolderColumn();
    await list.search(names.term);
    await list.expectRowVisible(names.inOther);
    await list.search('');
    await list.expectRowVisible(names.inOpen);
    await list.expectRowAbsent(names.inOther);
    await list.expectNoFolderColumn();
  });

  test('a click on the open folder in the rail returns the search to This folder', {
    tag: ['@P1'],
  }, async () => {
    const list = pm.sloListPage;
    await list.gotoFolder(ORG, openFolderId);
    await list.search(names.term);
    await list.selectSearchScope('all');
    await list.expectRowVisible(names.inOther);

    await list.clickRailFolder(names.openFolder);
    await list.expectSearchScope('this');
    await list.expectRowAbsent(names.inOther);
    await list.expectRowVisible(names.inOpen);
    await list.expectNoFolderColumn();
  });

  test('All folders and its term survive a trip to an SLO and back', {
    tag: ['@P1'],
  }, async ({ page }) => {
    const list = pm.sloListPage;
    await list.gotoFolder(ORG, openFolderId);
    await list.search(names.term);
    await list.selectSearchScope('all');
    await list.expectRowVisible(names.inOther);

    await list.openRow(names.inOther);
    await expect(page).toHaveURL(/\/slos\/[^/?]+/, { timeout: 15000 });
    await page.goBack();

    await list.expectSearchScope('all');
    await list.expectRowVisible(names.inOther);
    await list.expectFolderCell(names.inOther, names.otherFolder);
  });
});
