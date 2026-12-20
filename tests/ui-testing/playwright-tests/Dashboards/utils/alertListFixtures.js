// One alerts folder per test, so parallel workers never share rows. Every name starts with
// ALERT_LIST_PREFIX, which the pre-test cleanup (cleanup.spec.js) sweeps.
const {
  uniq,
  urls,
  api,
  simpleAlert,
  realtimeAlert,
  createAlertFolder,
  listAlertsInFolder,
  deleteAlertInFolder,
  deleteAlertFolder,
} = require("../../utils/alerts-api-helpers.js");
const testLogger = require("../../utils/test-logger.js");

export const ALERT_LIST_PREFIX = "e2e_alertlist_";

// example.com passes the destination SSRF guard everywhere; the shared auto_p0_dest (own
// ingest URL) does not. These alerts never fire, so nothing is ever sent.
export const ALERT_LIST_DESTINATION = `${ALERT_LIST_PREFIX}dest`;
const DESTINATION_URL = "https://example.com/e2e-alert-list";

// The global setup always ingests e2e_automate, so the alerts' stream exists on every run.
const STREAM = "e2e_automate";

let destinationOnce = null;

// Once per worker; a create that fails because it already exists is fine.
export function ensureAlertListDestination(page) {
  if (!destinationOnce) {
    destinationOnce = (async () => {
      const body = { name: ALERT_LIST_DESTINATION, url: DESTINATION_URL, method: "post", type: "http", headers: {}, template: "" };
      const created = await api(page, "post", `${urls().v1}/alerts/destinations`, body);
      if (created.ok()) return;
      const existing = await api(page, "get", `${urls().v1}/alerts/destinations/${ALERT_LIST_DESTINATION}`);
      if (!existing.ok()) {
        throw new Error(`create destination -> ${created.status()}: ${await created.text()}`);
      }
    })().catch((error) => {
      destinationOnce = null; // let the next test retry rather than inherit the failure
      throw error;
    });
  }
  return destinationOnce;
}

// Disabled, so the panel files it under "paused".
export function pausedAlert(name) {
  return { ...simpleAlert(name), stream_name: STREAM, enabled: false, destinations: [ALERT_LIST_DESTINATION] };
}

// Enabled but never matches, so it has no outcome ("unknown") and never needs the scheduler.
export function idleRealtimeAlert(name) {
  const alert = realtimeAlert(name);
  alert.stream_name = STREAM;
  alert.destinations = [ALERT_LIST_DESTINATION];
  alert.query_condition.conditions.conditions.conditions = [
    { filterType: "condition", column: "kubernetes_namespace_name", operator: "=", value: "e2e_never_matches", logicalOperator: "AND" },
  ];
  return alert;
}

export async function createAlertInFolder(page, folderId, payload) {
  const response = await api(page, "post", `${urls().v2}/alerts?folder=${folderId}`, payload);
  if (!response.ok()) {
    throw new Error(`create alert "${payload.name}" -> ${response.status()}: ${await response.text()}`);
  }
}

export async function alertIdsByName(page, folderId) {
  const list = await listAlertsInFolder(page, folderId);
  return Object.fromEntries(list.map((alert) => [alert.name, alert.alert_id]));
}

// Name order (pausedA, pausedM, live) differs from state order (live first). onCreated runs
// before any alert is created, so a seed that fails halfway is still cleaned up.
export async function seedAlertListFolder(page, { onCreated } = {}) {
  await ensureAlertListDestination(page);
  // uniq appends "_<random>", so the folder and every alert name start with ALERT_LIST_PREFIX.
  const prefix = uniq(ALERT_LIST_PREFIX.slice(0, -1));
  const folderId = await createAlertFolder(page, prefix);
  if (!folderId) throw new Error(`create alert folder "${prefix}" returned no folderId`);
  const names = {
    pausedA: `${prefix}_a_paused`,
    pausedM: `${prefix}_m_paused`,
    live: `${prefix}_z_live`,
  };
  const fx = { prefix, folderId, names, ids: {} };
  onCreated?.(fx);
  await createAlertInFolder(page, folderId, pausedAlert(names.pausedA));
  await createAlertInFolder(page, folderId, pausedAlert(names.pausedM));
  await createAlertInFolder(page, folderId, idleRealtimeAlert(names.live));
  fx.ids = await alertIdsByName(page, folderId);
  testLogger.info("Seeded alert list folder", { folder: prefix, folderId, alerts: Object.keys(fx.ids) });
  return fx;
}

// Re-reads the folder so alerts a test added after the seed are deleted too.
export async function cleanupAlertListFolder(page, fx) {
  if (!fx) return;
  const ids = await alertIdsByName(page, fx.folderId).catch(() => fx.ids);
  for (const id of Object.values(ids)) {
    await deleteAlertInFolder(page, id, fx.folderId);
  }
  await deleteAlertFolder(page, fx.folderId);
  testLogger.info("Cleaned up alert list folder", { folderId: fx.folderId });
}

// `seedAlertList()` seeds a folder on demand; teardown deletes every seeded folder, pass or fail.
export function withAlertListFolders(baseTest) {
  return baseTest.extend({
    seedAlertList: async ({ page }, use) => {
      const seeded = [];
      await use(() => seedAlertListFolder(page, { onCreated: (fx) => seeded.push(fx) }));
      for (const fx of seeded) await cleanupAlertListFolder(page, fx);
    },
  });
}
