// ENT#3566: an imported alert keeps a negative tz_offset and a threshold of 0 through the real save, and an out-of-range offset is refused.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { AlertImportPage } = require('../../../pages/alertsPages/alertImportPage.js');
const { uniqueSuffix } = require('../../utils/unique-suffix.js');

const SEED = `e2e_3566_${uniqueSuffix()}`;
const OK_NAME = `${SEED}_ok`;
const BAD_NAME = `${SEED}_bad`;
const FOLDER = 'default';

const importFile = (name, tzOffset, sink) => ([{
  name,
  org_id: '',
  stream_type: 'logs',
  stream_name: sink.streamName,
  is_real_time: false,
  query_condition: {
    type: 'custom',
    conditions: [{ column: 'message', operator: '=', value: 'x', ignore_case: false }],
    sql: null, promql: null, promql_condition: null, aggregation: null, vrl_function: null, search_event_type: null, multi_time_range: [],
  },
  trigger_condition: { period: 10, operator: '>=', threshold: 0, frequency: 5, cron: '', frequency_type: 'minutes', silence: 0, timezone: 'UTC', tolerance_in_secs: null },
  destinations: [sink.destinationName],
  context_attributes: {},
  row_template: '',
  description: '',
  enabled: false,
  tz_offset: tzOffset,
}]);

test.describe('Alert import keeps tz_offset and a zero threshold (ENT#3566)', { tag: ['@alerts', '@regression', '@P2'] }, () => {
  test.describe.configure({ mode: 'serial' });
  const sink = {};
  let pm;
  let importer;
  let tmpDir;

  const savedAlerts = async () => (await pm.apiCleanup.fetchAlertsInFolder(FOLDER)).filter((a) => a.name === OK_NAME || a.name === BAD_NAME);

  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: 'playwright-tests/utils/auth/user.json' });
    const page = await context.newPage();
    try {
      await navigateToBase(page);
      const api = new PageManager(page).apiCleanup;
      await api.seedAlertsInFolder(FOLDER, 0, SEED, { sink });
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e3566-'));
    } finally {
      await page.close();
      await context.close();
    }
  });

  test.afterAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: 'playwright-tests/utils/auth/user.json' });
    const page = await context.newPage();
    try {
      await navigateToBase(page);
      const api = new PageManager(page).apiCleanup;
      for (const alert of (await api.fetchAlertsInFolder(FOLDER)).filter((a) => a.name === OK_NAME || a.name === BAD_NAME)) {
        await api.deleteAlert(alert.alert_id, FOLDER);
      }
      await api.deleteAlertDestination(sink.destinationName);
      await api.deleteAlertTemplate(sink.templateName);
      await api.deleteStream(sink.streamName);
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    } finally {
      await page.close();
      await context.close();
    }
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    importer = new AlertImportPage(page);
  });

  test('tz_offset -330 and threshold 0 import, save and read back unchanged', async () => {
    const file = path.join(tmpDir, 'ok.json');
    fs.writeFileSync(file, JSON.stringify(importFile(OK_NAME, -330, sink)));
    await importer.open();
    await importer.importFile(file);
    await importer.expectBackOnAlertList();

    await expect.poll(async () => (await savedAlerts()).length, { timeout: 30000 }).toBe(1);
    const [listed] = await savedAlerts();
    const { body } = await pm.apiCleanup.getAlertById(listed.alert_id);
    expect(body.tz_offset, 'the offset survives the save').toBe(-330);
    expect(body.trigger_condition.threshold, 'a zero threshold is not dropped').toBe(0);
  });

  test('an offset outside -1439..1439 is refused and nothing is saved', async () => {
    const file = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(file, JSON.stringify(importFile(BAD_NAME, 2000, sink)));
    await importer.open();
    await importer.importFile(file);
    await importer.expectRefusedWith('-1439 to 1439');

    expect((await savedAlerts()).filter((a) => a.name === BAD_NAME)).toHaveLength(0);
  });
});
