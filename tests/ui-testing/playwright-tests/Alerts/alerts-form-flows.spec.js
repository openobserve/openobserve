// Copyright 2026 OpenObserve Inc.

// Cross-surface flows of the sectioned Add Alert form (openobserve#17703): Logs → Create alert,
// composite children, the "?" shortcuts and one real delivery through a self-hosted sink.
const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { DEST, seedAlertFixturesOnce } = require('../utils/alerts-api-helpers.js');
const fx = require('../utils/alert-form-fixtures.js');

let STREAM;
const ERROR_ROWS = 3;

test.describe('Alert form flows', { tag: ['@alertsForm', '@alerts', '@all'] }, () => {
    test.describe.configure({ mode: 'parallel' });
    let pm;
    let afs;
    const created = [];
    const sinks = [];

    test.beforeAll(async ({ request }) => {
        // Named per beforeAll: a parallel worker runs this hook again for later tests, after its afterAll deleted the last stream.
        STREAM = fx.afsStream('flows');
        await fx.seedLogStream({ request }, STREAM, fx.levelRows({ errors: ERROR_ROWS, infos: 20, marker: STREAM }));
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
        for (const sink of sinks.splice(0)) {
            expect(await fx.deleteSinkDestination(page, sink)).toEqual([200, 200]);
            expect(await fx.deleteStream(page, sink.sink)).toBe(200);
        }
        testLogger.testEnd(testInfo.title, testInfo.status);
    });

    test.afterAll(async ({ request }) => {
        expect(await fx.deleteStream({ request }, STREAM)).toBe(200);
    });

    test('Logs → Create alert opens the builder with the filter and threshold, and saves both', { tag: ['@P1'] }, async () => {
        const name = fx.afsName('from_logs');
        await pm.logsPage.openLogsWithQueryText(STREAM, "level='error'", '1h');
        await pm.logsPage.runQueryAndWaitForResults();
        await pm.logsPage.openCreateAlertFromLogs();

        // o2-enterprise#4077 item 4: the carried filter shows in the builder, with threshold 1 (fromLogs.ts).
        await afs.expectStreamPicked('logs', STREAM);
        await afs.expectBuilderChip('level', 'error');
        await afs.expectBuilderThreshold(1);

        await afs.nameAlert(name);
        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });
        expect(saved.alert.query_condition.type).toBe('custom');
        expect(fx.leafConditions(saved.alert)).toEqual([{ column: 'level', operator: '=', value: 'error' }]);
        expect(saved.alert.trigger_condition.threshold).toBe(1);
        expect(saved.alert.trigger_condition.operator).toBe('>=');
    });

    test('a composite never offers or auto-picks a real-time alert, and it saves', { tag: ['@P1'] }, async ({ page }) => {
        // The real-time alert sorts first, the case o2-enterprise#4078 reported as a 400 child_not_eligible.
        const realtime = await fx.createAlertViaApi(page, fx.realtimeAlertPayload(fx.afsName('0rt'), STREAM, DEST));
        const first = await fx.createAlertViaApi(page, fx.sqlAlertPayload(fx.afsName('1child'), STREAM, DEST));
        const second = await fx.createAlertViaApi(page, fx.sqlAlertPayload(fx.afsName('2child'), STREAM, DEST));
        created.push({ id: realtime }, { id: first }, { id: second });
        const composite = pm.compositeAlertsPage;
        await composite.limitCandidatesTo([realtime, first, second]);

        await composite.openCreate();
        await afs.nameAlert(fx.afsName('composite'));
        await composite.chooseCompositeType();
        await composite.addChild();
        await composite.addChild();
        await expect(composite.selectedChildRows()).toHaveCount(2);
        await expect(composite.selectedChild(first)).toBeVisible();
        await expect(composite.selectedChild(second)).toBeVisible();
        await expect(composite.selectedChild(realtime)).toHaveCount(0);
        expect(await composite.optionIdsFor(first, undefined, first)).not.toContain(realtime);

        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.unshift({ id: saved.id });
        expect(saved.alert.alert_type).toBe('composite');
        const expression = saved.alert.composite_condition.expression;
        expect(expression).toContain(`{${first}}`);
        expect(expression).toContain(`{${second}}`);
        expect(expression).not.toContain(`{${realtime}}`);
    });

    test('every global shortcut the "?" sheet lists works in the form, and the form still saves', { tag: ['@P1'] }, async () => {
        const name = fx.afsName('shortcuts');
        await afs.openNewFormFromList();
        await afs.nameAlert(name);
        await afs.pickStream('logs', STREAM);

        const formUrl = afs.formUrl();
        await afs.openShortcutCheatsheet();
        // o2-enterprise#4078 (dd1fb5ef): the section-jump rows the form never supported are gone.
        await afs.expectCheatsheetRows({
            present: ['commandPalette', 'openCheatsheet', 'closeDialog', 'openOrgSwitcher'],
            absent: ['sectionedFormNextStop', 'sectionedFormPrevStop', 'sectionedFormNextSection', 'sectionedFormPrevSection'],
        });
        await afs.closeWithEscape('cheatsheet');
        await afs.openCommandPaletteWithShortcut();
        await afs.closeWithEscape('palette');
        await afs.openOrgSwitcherWithShortcut();
        await afs.expectStillOnForm(formUrl);

        await afs.pickIntent('countWhere');
        await afs.expectSentenceWhere('level', 'error');
        await afs.setSentenceThreshold(1);
        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });
        expect(saved.alert.name).toBe(name);
        expect(saved.alert.stream_name).toBe(STREAM);
    });

    test('an alert saved through the form delivers exactly one notification to its destination', { tag: ['@P0'] }, async ({ page }) => {
        test.setTimeout(300000);
        const name = fx.afsName('delivery');
        const sink = {
            destination: fx.afsName('dest'), template: fx.afsName('tmpl'),
            sink: fx.afsStream('sink'), marker: fx.afsName('marker'),
        };
        await fx.createSinkDestination(page, sink);
        sinks.push(sink);

        await afs.openCountEventsForm(name, STREAM, { field: 'level', value: 'error', threshold: 1 });
        await afs.setCheckEveryMinutes(1);
        await afs.pickDestination(sink.destination);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });
        expect(saved.alert.destinations).toEqual([sink.destination]);
        expect(saved.alert.trigger_condition.frequency).toBe(1);

        // The seeded error rows sit inside the first check's window; Notify at most every holds any second one.
        await expect
            .poll(async () => (await fx.deliveredRows(page, sink.sink, name)).length, { timeout: 240000, intervals: [5000] })
            .toBeGreaterThanOrEqual(1);
        const rows = await fx.deliveredRows(page, sink.sink, name);
        expect(rows).toHaveLength(1);
        expect(rows[0].marker).toBe(sink.marker);
    });
});
