// Copyright 2026 OpenObserve Inc.

// Would Have Fired and Test it on seeded rows (openobserve#17703, o2-enterprise#4078).
const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { DEST, seedAlertFixturesOnce } = require('../utils/alerts-api-helpers.js');
const fx = require('../utils/alert-form-fixtures.js');

let STREAM;
// 3 matching rows in one window: threshold 1 fires, threshold 13 never does.
const ERROR_ROWS = 3;
// Dry runs check on multiples of Check every (10 min, alertBacktest.ts frequencyCheckTimes), so rows must predate the last check.
const DATA_AGE_MINUTES = 15;

test.describe('Alert form dry runs', { tag: ['@alertsForm', '@alerts', '@all'] }, () => {
    test.describe.configure({ mode: 'parallel' });
    let pm;
    let afs;
    const created = [];

    test.beforeAll(async ({ request }) => {
        // Named per beforeAll: a parallel worker runs this hook again for later tests, after its afterAll deleted the last stream.
        STREAM = fx.afsStream('dryrun');
        await fx.seedLogStream({ request }, STREAM, fx.levelRows({ errors: ERROR_ROWS, infos: 20, marker: STREAM, ageMinutes: DATA_AGE_MINUTES }));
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
        expect(leaked, 'every alert a test saved is deleted').toEqual([]);
        testLogger.testEnd(testInfo.title, testInfo.status);
    });

    test.afterAll(async ({ request }) => {
        expect(await fx.deleteStream({ request }, STREAM)).toBe(200);
    });

    test('Would Have Fired waits for a complete condition, then follows the threshold', { tag: ['@P1'] }, async () => {
        const name = fx.afsName('whf');
        await afs.openNewFormFromList();
        await afs.nameAlert(name);
        await afs.pickStream('logs', STREAM);
        // o2-enterprise#4078: with only a stream there is no estimate while Alert when still waits.
        await afs.expectThresholdWaits(/^Pick a (field and )?value in Where first$/);
        await afs.expectNoBacktest();

        await afs.pickIntent('countWhere');
        await afs.expectSentenceWhere('level', 'error');
        await afs.setSentenceThreshold(1);
        // Verdict wording from en-US alerts.sections.backtest (verdictSome / verdictNone / verdictHighest).
        await afs.expectBacktestVerdict(/^Would have alerted (once|\d+ times) in the last 24 h.*Highest value 3, threshold 1\.$/);
        await afs.setSentenceThreshold(13);
        await afs.expectBacktestVerdict(/^Would not have alerted in the last 24 h\..*threshold 13\.$/);

        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });
        expect(saved.alert.trigger_condition.threshold).toBe(13);
        expect(fx.leafConditions(saved.alert)).toEqual([{ column: 'level', operator: '=', value: 'error' }]);
    });

    test('Test it reports a firing verdict over the seeded rows and saves nothing', { tag: ['@P0'] }, async ({ page }) => {
        const name = fx.afsName('testit_fires');
        await afs.openCountEventsForm(name, STREAM, { field: 'level', value: 'error', threshold: 1 });

        expect(await afs.runTestIt(), 'the dry run answers 200').toBe(200);
        // en-US alerts.testRun.firedNoDestination: no destination is picked yet.
        await afs.expectTestRunSummary(/^Over the last 24 hours this would have fired (once|\d+ times?) .*no destination chosen\.$/);
        expect(await fx.alertIdByName(page, name), 'a dry run creates no alert').toBeNull();

        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });
        expect(saved.alert.name).toBe(name);
        expect(saved.alert.trigger_condition.threshold).toBe(1);
    });

    test('Test it reports a quiet verdict when the threshold is above the data', { tag: ['@P1'] }, async ({ page }) => {
        const name = fx.afsName('testit_quiet');
        await afs.openCountEventsForm(name, STREAM, { field: 'level', value: 'error', threshold: 13 });

        expect(await afs.runTestIt(), 'the dry run answers 200').toBe(200);
        // en-US alerts.testRun.neverFired.
        await afs.expectTestRunSummary('Over the last 24 hours this would not have fired.');
        expect(await fx.alertIdByName(page, name), 'a dry run creates no alert').toBeNull();

        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });
        expect(saved.alert.trigger_condition.threshold).toBe(13);
    });
});
