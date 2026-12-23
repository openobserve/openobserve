// Dashboard annotation sources: drafts, form checks, tab-aware queries and the marker limit (o2-enterprise#4183).

const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const PageManager = require('../../../pages/page-manager.js');
const testLogger = require('../../utils/test-logger.js');
const { orgIdentifier, ingestLogRows, createDashboard, deleteDashboard, deleteLogStream } = require('../../utils/dashboard-seed-api.js');
const {
  DEFAULT_TAB,
  SECOND_TAB,
  PANEL_A,
  PANEL_B,
  PANEL_T2,
  annotationRows,
  annotationDashboard,
  tabAwareSources,
  overLimitSources,
  trackSearches,
} = require('../../utils/annotation-source-fixtures.js');

const STREAM = `e2e_ent4183_${Date.now()}_${Math.floor(Math.random() * 1e4)}`;
const dashboardIds = [];
let seeded = null;

// One ingest per worker: every test reads the same rows and none of them writes to the stream.
const seedStream = (page) => (seeded ??= ingestLogRows(page, STREAM, annotationRows()));

async function seedDashboard(page, tag, sources) {
  await seedStream(page);
  const id = await createDashboard(page, annotationDashboard(`e2e_4183_${tag}_${Date.now()}`, STREAM, sources));
  dashboardIds.push(id);
  return id;
}

test.describe('Dashboard annotation sources (o2-enterprise#4183)', {
  tag: ['@bug-4183', '@P2', '@regression', '@dashboardRegression'],
}, () => {
  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage();
    while (dashboardIds.length) await deleteDashboard(page, dashboardIds.pop());
    await deleteLogStream(page, STREAM);
    await page.close();
  });

  test('a source queries only on the tab that shows its panels, over _search_stream, with number filters unquoted', async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    const pm = new PageManager(page);
    const annotations = pm.dashboardAnnotationSources;
    const dashboardId = await seedDashboard(page, 'tabs', tabAwareSources(STREAM));
    const searches = trackSearches(page);

    await annotations.openDashboard(orgIdentifier(), dashboardId, DEFAULT_TAB);
    await expect(annotations.panel(PANEL_A)).toBeVisible({ timeout: 30000 });

    // A tab switch cancels a query still in flight, so each one must end before the next click.
    await expect.poll(() => searches.finishedFor('latency').length, { timeout: 30000 }).toBe(1);
    const [builder] = searches.forSource('latency');
    expect(builder.endpoint).toBe('_search_stream');
    expect(builder.sql).toMatch(/latency > 140(?!')/);
    expect(builder.sql).not.toContain("'140'");

    expect(searches.forSource('src_t2')).toHaveLength(0);
    await annotations.tab(SECOND_TAB).click();
    await expect(annotations.panel(PANEL_T2)).toBeVisible({ timeout: 30000 });
    await expect.poll(() => searches.finishedFor('src_t2').length, { timeout: 30000 }).toBe(1);
    expect(searches.forSource('src_t2')[0].endpoint).toBe('_search_stream');

    // Back and forth again: results are kept per tab, so nothing is asked twice.
    await annotations.tab(DEFAULT_TAB).click();
    await expect(annotations.panel(PANEL_A)).toBeVisible({ timeout: 30000 });
    await annotations.tab(SECOND_TAB).click();
    await expect(annotations.panel(PANEL_T2)).toBeVisible({ timeout: 30000 });

    expect(searches.forSource('latency')).toHaveLength(1);
    expect(searches.forSource('src_t2')).toHaveLength(1);
    expect(searches.forSource('src_orphan')).toHaveLength(0);
    expect(searches.all().filter((s) => s.endpoint === '_search')).toHaveLength(0);
  });

  test('a source over the limit says markers may be missing, not that the latest ones are shown', async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    const pm = new PageManager(page);
    const annotations = pm.dashboardAnnotationSources;
    const dashboardId = await seedDashboard(page, 'limit', overLimitSources(STREAM));

    await annotations.openDashboard(orgIdentifier(), dashboardId, DEFAULT_TAB);

    const warning = annotations.panel(PANEL_A).locator(annotations.truncatedWarning);
    await expect(warning).toBeVisible({ timeout: 30000 });
    await expect(warning).toHaveAttribute('aria-label', /src_dense reached the limit of 500 markers, so some in this range may be missing/);
    await expect(warning).not.toHaveAttribute('aria-label', /latest/i);
    await expect(annotations.panel(PANEL_B).locator(annotations.truncatedWarning)).toHaveCount(0);
  });

  test('Escape on a typed source asks before leaving, and a kept draft reopens the form', async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    const pm = new PageManager(page);
    const annotations = pm.dashboardAnnotationSources;
    const dashboardId = await seedDashboard(page, 'draft', []);

    await annotations.openDashboard(orgIdentifier(), dashboardId, DEFAULT_TAB);
    await annotations.openAnnotationSettings();
    await annotations.startNewSource('kept draft source');

    await annotations.variablesTab.click();
    await annotations.annotationsTab.click();
    await expect(annotations.nameInput).toHaveValue('kept draft source');

    await annotations.nameInput.click();
    await page.keyboard.press('Escape');
    await expect(annotations.leaveDialog).toBeVisible();
    await expect(annotations.drawer).toBeVisible();

    await annotations.keepDraftFromLeaveDialog();
    await annotations.openAnnotationSettings();
    await expect(annotations.nameInput).toHaveValue('kept draft source');
  });

  test('the form names a field the query leaves out, requires panels, and keeps hand-picked panels as a list', async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    const pm = new PageManager(page);
    const annotations = pm.dashboardAnnotationSources;
    const dashboardId = await seedDashboard(page, 'form', []);

    await annotations.openDashboard(orgIdentifier(), dashboardId, DEFAULT_TAB);
    await annotations.openAnnotationSettings();
    await annotations.startNewSource('hand picked');
    await annotations.useCustomSql(`SELECT _timestamp, service FROM "${STREAM}"`);

    await annotations.titleInput.fill('{service} {version}');
    await annotations.runPreview();
    await expect(annotations.previewFlags.filter({ hasText: '{version} is not in the query result' })).toBeVisible();
    await expect(annotations.saveBtn).toBeDisabled();

    await annotations.titleInput.fill('{service}');
    await annotations.runPreview();
    await expect(annotations.previewFlags.filter({ hasText: 'is not in the query result' })).toHaveCount(0);
    await expect(annotations.saveBtn).toBeEnabled();

    // Unticking Select all leaves no panel, which the required field refuses.
    await annotations.openPanelsPicker();
    await annotations.panelsSelectAll.click();
    await annotations.closePanelsPicker();
    await annotations.saveBtn.click();
    await expect(annotations.panelsError).toContainText('Select at least one panel');
    await expect(annotations.form).toBeVisible();

    await annotations.openPanelsPicker();
    for (const panelId of [PANEL_A, PANEL_B, PANEL_T2]) await annotations.panelOption(panelId).click();
    await annotations.closePanelsPicker();
    await expect(annotations.panelsTrigger).not.toContainText('All time-series panels');

    await annotations.saveBtn.click();
    await expect(annotations.sourcePanelsCell('hand picked')).toHaveText(/3 panels/);
  });
});
