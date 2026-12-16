// Copyright 2026 OpenObserve Inc.

// Apply to Form from the anomaly form (o2-enterprise#4077 item 3). The anomaly route is enterprise-only,
// so this spec is listed only in the ENT overlay (ci_matrix.ent.json), never in the OSS matrix.
const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { DEST, seedAlertFixturesOnce } = require('../utils/alerts-api-helpers.js');
const { makeEntry, buildManifest, buildAlertFile, routeLibrary } = require('../fixtures/alertLibraryFixture.js');
const fx = require('../utils/alert-form-fixtures.js');

let LIB_STREAM;

test.describe('Alert form library drawer on the anomaly form', { tag: ['@alertsForm', '@alerts', '@all'] }, () => {
    let pm;
    let afs;
    let entry;
    const created = [];

    test.beforeAll(async ({ request }) => {
        // Named per beforeAll: a parallel worker runs this hook again for later tests, after its afterAll deleted the last stream.
        LIB_STREAM = fx.afsStream('libanom');
        await fx.seedLogStream({ request }, LIB_STREAM, fx.levelRows({ errors: 3, infos: 20, marker: LIB_STREAM }));
    });

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        await seedAlertFixturesOnce(page);
        pm = new PageManager(page);
        afs = pm.alertFormSections;
        entry = makeEntry(0, {
            name: fx.afsName('lib_anom'), title: 'AFS anomaly-form library alert', severity: 'critical',
            pack: 'observability', category: 'afs-signals', stream: LIB_STREAM, required_streams: [LIB_STREAM],
        });
        await routeLibrary(page, { manifest: buildManifest([entry]), entries: [entry], fileFor: (e) => buildAlertFile(e) });
    });

    test.afterEach(async ({ page }, testInfo) => {
        const leaked = await fx.deleteAlerts(page, created.splice(0));
        expect(leaked, 'every alert a test saved is deleted').toEqual([]);
        testLogger.testEnd(testInfo.title, testInfo.status);
    });

    test.afterAll(async ({ request }) => {
        expect(await fx.deleteStream({ request }, LIB_STREAM)).toBe(200);
    });

    test('Apply to Form on /alerts/anomaly/add fills the form with the library alert', { tag: ['@P1'] }, async ({ page }) => {
        await afs.openAnomalyAddRoute();
        await afs.expectAlertKind('anomaly');
        await afs.openLibraryDrawer();
        await afs.applyLibraryEntry(entry.id);

        // o2-enterprise#4077 item 3: the form now shows the title, stream, library SQL and Scheduled.
        await expect(page).toHaveURL(/\/alerts\/add\?.*prefill=library/, { timeout: 15000 });
        await afs.expectAlertKind('false');
        await afs.expectStreamPicked('logs', LIB_STREAM);
        await afs.expectHeaderName(entry.name);
        await afs.expectSqlQueryShown(`FROM "${LIB_STREAM}"`);

        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });
        expect(saved.alert.name).toBe(entry.name);
        expect(saved.alert.is_real_time).toBe(false);
        expect(saved.alert.query_condition.type).toBe('sql');
        expect(saved.alert.context_attributes).toMatchObject({ library_id: entry.id });
    });
});
