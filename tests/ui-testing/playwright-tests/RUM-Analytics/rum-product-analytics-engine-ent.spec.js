const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { rumTestContext } = require('../utils/rum-env.js');
const { seedRumAnalytics, runAppId, DAY_MS, HOUR_MS } = require('../utils/rum-analytics-ingestion.js');

const NOW = Date.now();
let facts = null;

test.describe('RUM Product Analytics on the real engine', () => {
  test.describe.configure({ mode: 'serial' });
  test.use({ timezoneId: 'UTC' });

  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage();
    facts = await seedRumAnalytics(page, { appId: runAppId('pa-engine'), nowMs: NOW });
    await page.close();
    testLogger.info('Engine seed ready', { appId: facts.appId, sessions: facts.sessions });
  });

  test.beforeEach(async ({}, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
  });

  const basic = (user, pass) => ({ Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` });
  const eventsUrl = (baseUrl, orgId) =>
    `${baseUrl}/api/${orgId}/rum/analytics/named_events?app=${encodeURIComponent(facts.appId)}`;
  const funnelsUrl = (baseUrl, orgId) =>
    `${baseUrl}/api/${orgId}/rum/analytics/funnels?app=${encodeURIComponent(facts.appId)}`;
  // page.request carries the global login's root cookie, which the server prefers over a Basic header.
  const apiAs = (playwright, headers) =>
    playwright.request.newContext({ extraHTTPHeaders: headers, storageState: { cookies: [], origins: [] } });

  test('a viewer role lists named events but gets 403 creating one (enterprise only)', {
    tag: ['@rum', '@rumAnalytics', '@enterprise', '@P1'],
  }, async ({ page, playwright }) => {
    const { orgId, baseUrl, email, password } = rumTestContext();

    const root = await apiAs(playwright, basic(email, password));
    const viewer = `pa-viewer-${facts.appId}@e2e.test`;
    const viewerPassword = 'Viewer#12345678';
    let asViewer = null;
    let strayId = null;
    try {
      const created = await root.post(`${baseUrl}/api/${orgId}/users`, {
        data: { email: viewer, password: viewerPassword, role: 'viewer', first_name: 'pa', last_name: 'viewer' },
      });
      expect(created.ok(), await created.text()).toBe(true);
      asViewer = await apiAs(playwright, basic(viewer, viewerPassword));
      expect((await asViewer.get(eventsUrl(baseUrl, orgId))).status()).toBe(200);
      const res = await asViewer.post(eventsUrl(baseUrl, orgId), {
        data: { name: 'Viewer write', rules: [{ t: 'view', op: 'eq', value: '/web/a' }] },
      });
      if (res.status() === 201) strayId = (await res.json()).id;
      expect(res.status(), await res.text()).toBe(403);
    } finally {
      if (strayId) {
        await root.delete(
          `${baseUrl}/api/${orgId}/rum/analytics/named_events/${strayId}?app=${encodeURIComponent(facts.appId)}&force=true`,
        );
      }
      await root.delete(`${baseUrl}/api/${orgId}/users/${encodeURIComponent(viewer)}`);
      await asViewer?.dispose();
      await root.dispose();
    }
  });

  // A role built only from the preset dropdown, assigned to a user with no base rights (CR-31).
  for (const [preset, canWrite] of [['rum_viewer', false], ['rum_editor', true]]) {
    test(`a ${preset} preset role reads RUM data and ${canWrite ? 'can' : 'cannot'} write named events (enterprise only)`, {
      tag: ['@rum', '@rumAnalytics', '@enterprise', '@P1'],
    }, async ({ page, playwright }) => {
      const { orgId, baseUrl, email, password } = rumTestContext();

      const pm = new PageManager(page);
      const iam = pm.iamFormValidation;
      const role = `pa_${preset}_${facts.appId.slice(-8)}`.replace(/-/g, '_');
      const user = `pa-${preset}-${facts.appId}@e2e.test`;
      const userPassword = 'Preset#12345678';
      let eventId = null;
      let strayFunnelId = null;
      const root = await apiAs(playwright, basic(email, password));
      let asUser = null;
      try {
        await navigateToBase(page);
        await iam.navigateToRolesTab();
        await iam.openRoleForm();
        await iam.fillRoleName(role);
        await iam.getRoleStartFromSelectLocator().click();
        for (const v of ['custom', 'readonly', 'dbm', 'k8s', 'rum_viewer', 'rum_editor']) {
          await expect(iam.getRoleStartFromOptionLocator(v)).toBeVisible();
        }
        await iam.getRoleStartFromOptionLocator(preset).click();
        await iam.submitRoleForm();
        await expect(page).toHaveURL(new RegExp(`preset=${preset}`), { timeout: 30000 });
        // Creating from a preset saves its grants in the same action; a role that lands empty grants nothing.
        await expect
          .poll(async () => {
            const res = await root.get(`${baseUrl}/api/${orgId}/roles/${role}/permissions`);
            return res.ok() ? (await res.json()).length : 0;
          }, { timeout: 30000 })
          .toBeGreaterThan(0);

        const made = await root.post(`${baseUrl}/api/${orgId}/users`, {
          data: { email: user, password: userPassword, role: 'user', first_name: 'pa', last_name: preset },
        });
        expect(made.ok(), await made.text()).toBe(true);
        const bound = await root.put(`${baseUrl}/api/${orgId}/roles/${role}`, {
          data: { add: [], remove: [], add_users: [user], remove_users: [] },
        });
        expect(bound.ok(), await bound.text()).toBe(true);

        asUser = await apiAs(playwright, basic(user, userPassword));
        const search = await asUser.post(`${baseUrl}/api/${orgId}/_search?type=logs&search_type=RUM`, {
          data: {
            query: {
              sql: `SELECT COUNT(*) AS n FROM "_rumdata" WHERE application_id = '${facts.appId}'`,
              start_time: (NOW - 30 * DAY_MS) * 1000,
              end_time: (NOW + HOUR_MS) * 1000,
              from: 0,
              size: 1,
            },
          },
        });
        expect(search.status(), await search.text()).toBe(200);
        expect((await asUser.get(eventsUrl(baseUrl, orgId))).status()).toBe(200);
        const write = await asUser.post(eventsUrl(baseUrl, orgId), {
          data: { name: `Preset ${preset}`, rules: [{ t: 'view', op: 'eq', value: '/web/a' }] },
        });
        if (write.status() === 201) eventId = (await write.json()).id;
        expect(write.status(), await write.text()).toBe(canWrite ? 201 : 403);

        const rules = [{ t: 'view', op: 'eq', value: '/web/a' }];
        const eventUrl = (id) =>
          `${baseUrl}/api/${orgId}/rum/analytics/named_events/${id}?app=${encodeURIComponent(facts.appId)}`;
        if (canWrite) {
          const put = await asUser.put(eventUrl(eventId), { data: { name: `Preset ${preset} edited`, rules, version: 1 } });
          expect(put.status(), await put.text()).toBe(200);
          const del = await asUser.delete(eventUrl(eventId));
          expect(del.status(), await del.text()).toBe(204);
          eventId = null;
        } else {
          const rootEvent = await root.post(eventsUrl(baseUrl, orgId), { data: { name: `Root ${preset}`, rules } });
          expect(rootEvent.status(), await rootEvent.text()).toBe(201);
          eventId = (await rootEvent.json()).id;
          const put = await asUser.put(eventUrl(eventId), { data: { name: 'Viewer edit', rules, version: 1 } });
          expect(put.status(), await put.text()).toBe(403);
          const del = await asUser.delete(eventUrl(eventId));
          expect(del.status(), await del.text()).toBe(403);
          const funnel = await asUser.post(funnelsUrl(baseUrl, orgId), {
            data: {
              name: `Viewer funnel ${preset}`,
              def: { s: [['p', '/web/a'], ['c', 'b-btn']], u: 'sessions', w: 'session' },
              sql: 'SELECT 1 AS x_axis_1 FROM "_rumdata"',
            },
          });
          if (funnel.status() === 201) strayFunnelId = (await funnel.json()).id;
          expect(funnel.status(), await funnel.text()).toBe(403);
        }
      } finally {
        if (strayFunnelId) {
          await root.delete(
            `${baseUrl}/api/${orgId}/rum/analytics/funnels/${strayFunnelId}?app=${encodeURIComponent(facts.appId)}`,
          );
        }
        if (eventId) {
          await root.delete(
            `${baseUrl}/api/${orgId}/rum/analytics/named_events/${eventId}?app=${encodeURIComponent(facts.appId)}&force=true`,
          );
        }
        await root.delete(`${baseUrl}/api/${orgId}/users/${encodeURIComponent(user)}`);
        await root.delete(`${baseUrl}/api/${orgId}/roles/${role}`);
        await asUser?.dispose();
        await root.dispose();
      }
    });
  }
});
