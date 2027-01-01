// One app links our SDK and the Datadog SDK: both must report the same user activity, and neither may take the other's data.
const { isDeepStrictEqual } = require('node:util');
const { test, expect } = require('@playwright/test');
const { DatadogIntake } = require('./datadogIntake');
const { runFlowAsync } = require('./maestro');
const { search, pollUntil } = require('./ooClient');
const cfg = require('./config');

const LAUNCH_ORDERS = [false, true, false, true];
const LATE_BATCH_WAIT_MS = 20000;

const countBy = (items, key) =>
  items.reduce((acc, item) => ({ ...acc, [key(item)]: (acc[key(item)] || 0) + 1 }), {});

const uniqueBy = (items, key) => [...new Map(items.map((item) => [key(item), item])).values()];

function summarize(events, logs) {
  const views = uniqueBy(
    events.filter((e) => e.type === 'view'),
    (e) => e.viewId,
  );
  const actions = events.filter((e) => e.type === 'action');
  const resources = events.filter((e) => e.type === 'resource' && e.url.includes('/app/'));
  const errors = events.filter((e) => e.type === 'error' && !e.isCrash);
  return {
    sessions: new Set(events.map((e) => e.sessionId)).size,
    views: countBy(views, (e) => e.viewName),
    customActions: actions.filter((e) => e.actionType === 'custom').length,
    taps: actions.filter((e) => e.actionType === 'tap').length,
    resources: countBy(resources, (e) => `${new URL(e.url).pathname} ${e.status}`),
    handledErrors: errors.filter((e) => e.message === 'coexist handled error').length,
    logs: logs.filter((message) => message === 'coexist log').length,
  };
}

const fromDatadog = (e) => ({
  type: e.type,
  sessionId: e.session?.id,
  viewId: e.view?.id,
  viewName: e.view?.name,
  actionType: e.action?.type,
  url: e.resource?.url || '',
  status: e.resource?.status_code,
  message: e.error?.message,
  isCrash: e.error?.is_crash === true,
});

const fromOpenObserve = (r) => ({
  type: r.type,
  sessionId: r.session_id,
  viewId: r.view_id,
  viewName: r.view_name,
  actionType: r.action_type,
  url: r.resource_url || '',
  status: r.resource_status_code,
  message: r.error_message,
  isCrash: r.error_is_crash === true,
});

const userActivity = (events) => events.filter((e) => e.type !== 'telemetry');

const launchesOf = (screen, views) =>
  Object.entries(views).reduce((n, [name, count]) => (name.endsWith(screen) ? n + count : n), 0);

const messagesSince = (logs, start) => logs.filter((l) => Date.parse(l.date) >= start).map((l) => l.message);

// Rows carry their arrival time in _timestamp, so an earlier phase's late batch is excluded by the event's own date.
async function openObserveData(service, start) {
  const rows = await search(
    `SELECT * FROM ${cfg.RUM_STREAM} WHERE service='${service}' AND date >= ${start} ORDER BY _timestamp`,
    start,
    undefined,
    1000,
  );
  const logs = await search(
    `SELECT date, message FROM ${cfg.RUM_LOG_STREAM} WHERE service='${service}'`,
    start,
    undefined,
    1000,
  );
  return { events: userActivity(rows).map(fromOpenObserve), logs: messagesSince(logs, start) };
}

function coexistSuite({
  name,
  tags,
  appId,
  screens,
  device = '',
  setDatadogFirst = () => {},
  datadogReportsCrash,
  tracksEveryRequest = false,
}) {
  test.describe.configure({ mode: 'serial' });
  test.describe(name, () => {
    const intake = new DatadogIntake(cfg.DD_INTAKE_PORT);
    let start;

    const drive = async (flow, datadogFirst = false) => {
      setDatadogFirst(datadogFirst);
      await runFlowAsync(`coexist/${flow}.yaml`, {
        device,
        env: { APP_ID: appId, DATADOG_FIRST: String(datadogFirst) },
      });
    };

    const beginPhase = () => {
      start = Date.now();
      intake.clear();
    };

    const collect = async () => {
      const ours = await openObserveData(cfg.COEXIST_SERVICE, start);
      const events = userActivity(intake.rum)
        .filter((e) => e.date >= start)
        .map(fromDatadog);
      return {
        openobserve: { ...ours, summary: summarize(ours.events, ours.logs) },
        datadog: { events, summary: summarize(events, messagesSince(intake.logs, start)) },
      };
    };

    // Reads once more after the data looks complete, because a duplicate can arrive in a later batch.
    const collectSettled = async (isComplete) => {
      await pollUntil(collect, isComplete, { tries: 24, delayMs: 5000 });
      await new Promise((resolve) => setTimeout(resolve, LATE_BATCH_WAIT_MS));
      return collect();
    };

    test.beforeAll(() => intake.start());
    test.afterAll(() => intake.stop());

    test(
      'both SDKs report the same sessions, views, actions, resources, errors and logs',
      { tag: [...tags, '@P0'] },
      async () => {
        test.setTimeout(15 * 60 * 1000);
        beginPhase();
        for (const datadogFirst of LAUNCH_ORDERS) await drive('launch', datadogFirst);

        const launches = LAUNCH_ORDERS.length;
        const expected = {
          sessions: launches,
          customActions: launches,
          resources: { '/app/ok 200': launches, '/app/missing 404': launches },
          handledErrors: launches,
          logs: launches,
        };
        const complete = (summary) =>
          Object.entries(expected).every(([key, value]) => isDeepStrictEqual(summary[key], value)) &&
          screens.every((screen) => launchesOf(screen, summary.views) === launches);
        const { openobserve, datadog } = await collectSettled(
          (d) =>
            complete(d.openobserve.summary) && isDeepStrictEqual(d.openobserve.summary, d.datadog.summary),
        );

        expect(openobserve.summary, 'OpenObserve received every launch').toMatchObject(expected);
        expect(datadog.summary, 'Datadog received every launch').toMatchObject(expected);
        expect(openobserve.summary.taps, 'taps were tracked').toBeGreaterThan(0);
        for (const screen of screens) {
          expect(launchesOf(screen, openobserve.summary.views), `${screen} views`).toBe(launches);
        }
        expect(openobserve.summary, 'both SDKs report the same activity').toEqual(datadog.summary);
        expect(intake.decodeErrors, 'every Datadog batch was readable').toEqual([]);
      },
    );

    test('neither SDK sends its data to the other', { tag: [...tags, '@P0'] }, async () => {
      const datadogEvents = userActivity(intake.rum);
      expect(datadogEvents.length, 'Datadog data to check').toBeGreaterThan(0);
      const datadogServices = new Set([...datadogEvents, ...intake.logs].map((e) => e.service));
      expect([...datadogServices], 'services at the Datadog intake').toEqual([cfg.COEXIST_DATADOG_SERVICE]);

      expect(intake.unexpectedPaths, 'uploads on a path the Datadog side does not use').toEqual([]);

      for (const stream of [cfg.RUM_STREAM, cfg.RUM_LOG_STREAM]) {
        const ours = await search(
          `SELECT service FROM ${stream} WHERE service LIKE 'coexist-%'`,
          start,
          undefined,
          1000,
        );
        const services = [...new Set(ours.map((r) => r.service))];
        expect(services, `services in ${stream}`).toEqual([cfg.COEXIST_SERVICE]);
      }
    });

    // Only where the SDK watches every request in the app; an OkHttp interceptor never sees another SDK's client.
    if (tracksEveryRequest) {
      test('OpenObserve does not record the Datadog uploads as app requests', { tag: tags }, async () => {
        const { openobserve } = await collect();
        const urls = openobserve.events.map((e) => e.url).filter(Boolean);
        expect(urls.length, 'app requests to check').toBeGreaterThan(0);
        expect(urls.filter((url) => !url.includes('/app/'))).toEqual([]);
      });
    }

    test('stopping the session starts a new one in both SDKs', { tag: tags }, async () => {
      beginPhase();
      await drive('stop-session');
      const bothRestarted = ({ openobserve, datadog }) =>
        openobserve.summary.sessions >= 2 && isDeepStrictEqual(openobserve.summary, datadog.summary);
      const { openobserve, datadog } = await collectSettled(bothRestarted);
      expect(openobserve.summary.sessions, 'sessions after one stop').toBe(2);
      expect(openobserve.summary, 'both SDKs report the same activity').toEqual(datadog.summary);
    });

    test('an app crash is reported exactly once', { tag: [...tags, '@P0'] }, async () => {
      beginPhase();
      await drive('crash');
      const crashes = (events) => events.filter((e) => e.type === 'error' && e.isCrash);
      const { openobserve, datadog } = await collectSettled(
        (d) =>
          crashes(d.openobserve.events).length > 0 &&
          (!datadogReportsCrash || crashes(d.datadog.events).length > 0),
      );
      expect(crashes(openobserve.events), 'crashes in OpenObserve').toHaveLength(1);
      expect(crashes(datadog.events), 'crashes in Datadog').toHaveLength(datadogReportsCrash ? 1 : 0);
    });
  });
}

module.exports = { coexistSuite };
