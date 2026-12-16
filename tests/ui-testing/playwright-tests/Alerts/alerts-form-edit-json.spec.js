// Copyright 2026 OpenObserve Inc.

// More → Edit JSON on saved SQL and PromQL alerts (o2-enterprise#4077 item 1, fixed in fd394d88).
const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { DEST, seedAlertFixturesOnce } = require('../utils/alerts-api-helpers.js');
const fx = require('../utils/alert-form-fixtures.js');

let STREAM, METRIC;

test.describe('Alert form Edit JSON', { tag: ['@alertsForm', '@alerts', '@all'] }, () => {
    test.describe.configure({ mode: 'parallel' });
    let pm;
    let afs;
    const created = [];

    test.beforeAll(async ({ request }) => {
        // Named per beforeAll: a parallel worker runs this hook again for later tests, after its afterAll deleted the last stream.
        STREAM = fx.afsStream('json');
        METRIC = fx.afsStream('jsonmetric');
        await fx.seedLogStream({ request }, STREAM, fx.levelRows({ errors: 3, infos: 20, marker: STREAM }));
        await fx.seedGaugeMetric({ request }, METRIC);
    });

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        await seedAlertFixturesOnce(page);
        pm = new PageManager(page);
        afs = pm.alertFormSections;
    });

    test.afterEach(async ({ page }, testInfo) => {
        const leaked = await fx.deleteAlerts(page, created.splice(0));
        expect(leaked, 'every alert a test made is deleted').toEqual([]);
        testLogger.testEnd(testInfo.title, testInfo.status);
    });

    test.afterAll(async ({ request }) => {
        expect(await fx.deleteStream({ request }, STREAM)).toBe(200);
        expect(await fx.deleteStream({ request }, METRIC, 'metrics')).toBe(200);
    });

    test('Edit JSON → Save with no change on a SQL alert saves and changes nothing', { tag: ['@P1'] }, async ({ page }) => {
        const id = await fx.createAlertViaApi(page, fx.sqlAlertPayload(fx.afsName('json_sql'), STREAM, DEST));
        created.push({ id });
        const before = await fx.readAlert(page, id);
        expect(before.status).toBe(200);

        await afs.openEditRoute(id);
        await afs.openEditJson();
        expect((await afs.editorJson()).name).toBe(before.body.name);
        const put = await afs.saveEditJson(id);
        // The bug answered 422 "Failed to parse V1 conditions" and left "Fix 1 issue" on the form.
        expect(put.status, put.text).toBe(200);
        await afs.expectBackOnAlertList();

        const after = await fx.readAlert(page, id);
        expect(after.status).toBe(200);
        expect(fx.comparableAlert(after.body)).toEqual(fx.comparableAlert(before.body));
    });

    test('Edit JSON → Save with no change on a PromQL alert saves and changes nothing', { tag: ['@P1'] }, async ({ page }) => {
        const id = await fx.createAlertViaApi(page, fx.promqlAlertPayload(fx.afsName('json_promql'), METRIC, DEST));
        created.push({ id });
        const before = await fx.readAlert(page, id);
        expect(before.status).toBe(200);

        await afs.openEditRoute(id);
        await afs.openEditJson();
        const put = await afs.saveEditJson(id);
        expect(put.status, put.text).toBe(200);
        await afs.expectBackOnAlertList();

        const after = await fx.readAlert(page, id);
        expect(fx.comparableAlert(after.body)).toEqual(fx.comparableAlert(before.body));
    });

    test('a threshold changed in Edit JSON is the only field that changes', { tag: ['@P1'] }, async ({ page }) => {
        const id = await fx.createAlertViaApi(page, fx.sqlAlertPayload(fx.afsName('json_edit'), STREAM, DEST));
        created.push({ id });
        const before = await fx.readAlert(page, id);
        expect(before.body.trigger_condition.threshold).toBe(1);

        await afs.openEditRoute(id);
        await afs.openEditJson();
        const json = await afs.editorJson();
        json.trigger_condition.threshold = 7;
        await afs.replaceEditorJson(json);
        const put = await afs.saveEditJson(id);
        expect(put.status, put.text).toBe(200);
        expect(put.sent.trigger_condition.threshold, 'the page sent the edited threshold').toBe(7);
        await afs.expectBackOnAlertList();

        const after = fx.comparableAlert((await fx.readAlert(page, id)).body);
        const expected = fx.comparableAlert(before.body);
        expected.trigger_condition.threshold = 7;
        expect(after).toEqual(expected);
    });
});
